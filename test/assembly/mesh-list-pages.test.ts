import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  answerList,
  gatherList,
  listPrefix,
} from "../../src/assembly/mesh-list.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  writeGuard,
  writeMeshNodeConfig,
} from "../../src/assembly/mesh-config.ts";
import { sortedFolderNames } from "../../src/adapters/fs/durable-io.ts";
import { devices } from "./mesh-devices.ts";

function fixture(count = 513) {
  const fleet = devices();
  const { root } = fleet.device("desk");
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
  const handle = answerList(
    root,
    undefined,
    () => {
      state.reads++;
      return state.items.slice().reverse();
    },
    () => state.time,
  );
  async function page(cursor = "", link = connection, caller = peer) {
    const request = Buffer.from(
      listPrefix + JSON.stringify({ path: "~", cursor }),
    );
    return JSON.parse(
      Buffer.from(await handle(request, caller, link.signal)).toString(),
    ) as { cursor?: string; entries?: { name: string }[]; error?: string };
  }
  return {
    root,
    state,
    peer,
    page,
    connection,
    handle,
    remove() {
      connection.abort();
      fleet.remove();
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
    expect(await f.page("", links[4])).toEqual({ error: "failed" });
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
