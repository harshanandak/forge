import { expect, spyOn, test } from "bun:test";
import * as io from "../../src/adapters/fs/durable-io.ts";
import { generateKeyPairSync } from "node:crypto";
import {
  answerList,
  gatherList,
  listPrefix,
} from "../../src/assembly/mesh-list.ts";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  writeGuard,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { sortedFolderNames } from "../../src/adapters/fs/durable-io.ts";

function fixture(count = 513, limits?: { entries: number; bytes: number }) {
  const base = mkdtempSync(join(tmpdir(), "mesh-pages-"));
  const root = join(base, "desk");
  writeMeshNodeConfig(root, { v: 1, files: true });
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: generateKeyPairSync("ed25519").publicKey,
  };
  const connection = new AbortController();
  const state = {
    reads: 0,
    time: 0,
    items: Array.from({ length: count }, (_, i) => ({
      name: "item" + String(i).padStart(6, "0"),
      kind: "other" as const,
    })),
  };
  const folder = join(base, "files");
  mkdirSync(folder);
  const handle = answerList(
    root,
    undefined,
    limits
      ? undefined
      : () => {
          state.reads++;
          return state.items.slice().reverse();
        },
    () => state.time,
    limits,
  );
  async function page(
    cursor = "",
    link = connection,
    caller = peer,
    path = "~",
  ) {
    const request = Buffer.from(listPrefix + JSON.stringify({ path, cursor }));
    return JSON.parse(
      Buffer.from(await handle(request, caller, link.signal)).toString(),
    ) as { cursor?: string; entries?: { name: string }[]; error?: string };
  }
  return {
    root,
    folder,
    state,
    peer,
    page,
    connection,
    handle,
    remove() {
      connection.abort();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

test("50,000 names take one enumeration and remain ordered when the directory changes", async () => {
  const f = fixture(50000);
  try {
    const expected = f.state.items.slice();
    let pages = 0;
    const result = await gatherList(
      {
        async exchange(request, signal) {
          const reply = await f.handle(request, f.peer, signal);
          if (++pages === 1) {
            f.state.items.shift();
            f.state.items.push({ name: "item000511a", kind: "other" });
          }
          return reply;
        },
      },
      f.connection.signal,
      "~",
    );
    expect(pages).toBe(98);
    expect(f.state.reads).toBe(1);
    expect(result).toEqual({ entries: expected });
    await f.page("item049663");
    expect(f.state.reads).toBe(2);
  } finally {
    f.remove();
  }
}, 15000);

test("only the expected cursor on the original live connection and peer resumes a listing", async () => {
  const f = fixture();
  const other = new AbortController();
  try {
    const { cursor } = await f.page();
    expect(cursor).toBe("item000511");
    f.state.items.pop();
    expect((await f.page(cursor, other)).entries).toEqual([]);
    expect(
      (await f.page(cursor, f.connection, { ...f.peer, nodeId: "other" }))
        .entries,
    ).toEqual([]);
    expect(f.state.reads).toBe(3);
    f.state.items.push({ name: "new", kind: "other" });
    await f.page();
    await f.page("item000510");
    expect(f.state.reads).toBe(5);
    await f.page();
    f.state.time += 15001;
    await f.page(cursor);
    expect(f.state.reads).toBe(7);
    await f.page();
    writeMeshNodeConfig(f.root, { v: 1, files: false });
    expect(await f.page(cursor)).toEqual({ error: "off" });
    expect(f.state.reads).toBe(8);
  } finally {
    other.abort();
    f.remove();
  }
}, 15000);

test("closing a connection and completing a listing each free a slot", async () => {
  const f = fixture();
  const links = Array.from({ length: 5 }, () => new AbortController());
  try {
    for (const link of links.slice(0, 4))
      expect((await f.page("", link)).cursor).toBe("item000511");
    writeFileSync(join(f.folder, "small"), "");
    expect(
      (await f.page("", links[4], f.peer, f.folder)).entries?.map(
        (item) => item.name,
      ),
    ).toEqual(["small"]);
    expect(f.state.reads).toBe(4);
    links[0]!.abort();
    expect((await f.page("", links[4])).cursor).toBe("item000511");
    expect((await f.page("item000511", links[4])).entries).toEqual([
      f.state.items[512]!,
    ]);
    expect((await f.page()).cursor).toBe("item000511");
  } finally {
    for (const link of links) link.abort();
    f.remove();
  }
}, 15000);

test("entry and UTF-8 byte limits refuse oversized listings", async () => {
  for (const [count, name] of [
    [100001, "x"],
    [40000, "界".repeat(300)],
  ] as const) {
    const item = { name, kind: "other" as const };
    await expect(
      sortedFolderNames("~", new AbortController().signal, () =>
        Array.from({ length: count }, () => item),
      ),
    ).rejects.toThrow("Folder listing limit exceeded");
  }
}, 5000);

test("a changed guard filters retained names on the next page", async () => {
  const f = fixture(514);
  try {
    const { cursor } = await f.page();
    writeGuard(f.root, [
      {
        field: "path",
        tool: "list_directory",
        pathPrefixes: [join(homedir(), "item000512")],
        result: "block",
        message: "stop",
      },
    ]);
    expect(await f.page(cursor)).toEqual({ entries: [f.state.items[513]!] });
    expect(f.state.reads).toBe(1);
  } finally {
    f.remove();
  }
}, 15000);

test("entry and byte overflow use live pages and respect sharing", async () => {
  for (const limits of [
    { entries: 3, bytes: 100000 },
    { entries: 2000, bytes: 2 },
  ]) {
    const f = fixture(1025, limits);
    const original = io.folderPage;
    const fallback = spyOn(io, "folderPage");
    try {
      for (const { name } of f.state.items)
        writeFileSync(join(f.folder, name), "");
      const page = (cursor = "") =>
        f.page(cursor, f.connection, f.peer, f.folder);
      const first = await page();
      const second = await page(first.cursor);
      const last = await page(second.cursor);
      expect(
        [first, second, last].flatMap((p) =>
          p.entries!.map((item) => item.name),
        ),
      ).toEqual(f.state.items.map((item) => item.name));
      expect(last.cursor).toBeUndefined();
      expect(fallback).toHaveBeenCalledTimes(3);
      fallback.mockImplementationOnce(async (...args) => {
        const result = await original(...args);
        writeMeshNodeConfig(f.root, { v: 1, files: false });
        return result;
      });
      expect(await page(first.cursor)).toEqual({ error: "off" });
      expect(await page(first.cursor)).toEqual({ error: "off" });
      expect(fallback).toHaveBeenCalledTimes(4);
    } finally {
      fallback.mockRestore();
      f.remove();
    }
  }
}, 15000);

test("an expired listing continues in the same order after overflow", async () => {
  const limits = { entries: 514, bytes: 100000 };
  const f = fixture(510, limits);
  try {
    const expected = [
      ...f.state.items.map((item) => item.name),
      "z",
      "界",
      "😀",
      "Ａ",
    ].sort();
    for (const name of expected.toReversed())
      writeFileSync(join(f.folder, name), "");
    const first = await f.page("", f.connection, f.peer, f.folder);
    f.state.time += 15001;
    limits.entries = 1;
    const last = await f.page(first.cursor, f.connection, f.peer, f.folder);
    expect(
      [...first.entries!, ...last.entries!].map((item) => item.name),
    ).toEqual(expected);
  } finally {
    f.remove();
  }
}, 15000);

test("overflow closes the reader at the first excess name", async () => {
  let reads = 0;
  let closed = false;
  function* names() {
    try {
      for (const name of ["界", "x", "y"]) {
        reads++;
        yield { name, kind: "other" as const };
      }
    } finally {
      closed = true;
    }
  }
  await expect(
    sortedFolderNames("~", new AbortController().signal, names, {
      entries: 3,
      bytes: 3,
    }),
  ).rejects.toThrow("Folder listing limit exceeded");
  expect(reads).toBe(2);
  expect(closed).toBe(true);
}, 5000);

test("a signal aborted before reserving a listing releases the slot immediately", async () => {
  const base = mkdtempSync(join(tmpdir(), "mesh-pages-abort-"));
  const root = join(base, "desk");
  const folder = join(base, "files");
  mkdirSync(folder);
  writeMeshNodeConfig(root, { v: 1, files: true });
  const peer = {
    nodeId: "laptop",
    role: "worker" as const,
    publicKey: generateKeyPairSync("ed25519").publicKey,
  };
  const items = Array.from({ length: 513 }, (_, i) => ({
    name: "item" + String(i).padStart(6, "0"),
    kind: "other" as const,
  }));
  const links = Array.from({ length: 3 }, () => new AbortController());
  const aborted = new AbortController();
  const probe = new AbortController();
  const originalCanonical = io.canonicalPath;
  const canonicalSpy = spyOn(io, "canonicalPath");
  let call = 0;
  let fifthEnteredNames = false;
  const send = async (link: AbortController, path: string) => {
    const request = Buffer.from(
      listPrefix + JSON.stringify({ path, cursor: "" }),
    );
    return JSON.parse(
      Buffer.from(await handle(request, peer, link.signal)).toString(),
    ) as { cursor?: string; entries?: { name: string }[]; error?: string };
  };
  const handle = answerList(root, undefined, async function* () {
    const index = ++call;
    if (index <= 3) {
      for (const item of items) yield item;
      return;
    }
    if (index === 4) {
      await send(probe, folder);
      return;
    }
    fifthEnteredNames = true;
  });
  try {
    for (const link of links)
      expect((await send(link, "~")).cursor).toBe("item000511");
    canonicalSpy.mockImplementation((path) => {
      if (path === folder && !aborted.signal.aborted) aborted.abort();
      return originalCanonical(path);
    });
    await send(aborted, folder);
    expect(fifthEnteredNames).toBe(true);
  } finally {
    canonicalSpy.mockRestore();
    for (const link of links) link.abort();
    aborted.abort();
    probe.abort();
    rmSync(base, { recursive: true, force: true });
  }
}, 15000);
